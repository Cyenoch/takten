import type { SchemaAST } from "effect";

import { fill, leftOut, unwrap, type NodeDef, type Sparse } from "./defaults";
import { formatPath, get, isObject, same, toJson, type JsonObject, type Path } from "./json";
import type { Schema } from "./parse";
import { ruleOf, type Rule } from "./rules";

const sortedPaths = (paths: readonly Path[]) =>
  paths.map((path) => JSON.stringify(path.map(String))).sort();

export const sameSparse = (a: Sparse, b: Sparse): boolean =>
  same(a.data, b.data) && same(sortedPaths(a.removed), sortedPaths(b.removed));

export interface MergeOptions {
  /** Whether `mine` was written last. */
  readonly mineIsLater: boolean;
  /** Who wins where the player has to decide. */
  readonly prefer: "mine" | "theirs";
}

/** Merges what was set, so that untouched defaults stay untouched. `asks` lists the places only a player can decide. */
export function mergeSparse(
  schema: Schema,
  base: Sparse,
  mine: Sparse,
  theirs: Sparse,
  { mineIsLater, prefer }: MergeOptions,
): { readonly sparse: Sparse; readonly asks: readonly string[] } {
  const asks: string[] = [];

  const join = (
    node: SchemaAST.AST,
    from: unknown,
    path: Path,
    [b, m, t]: readonly [Sparse, Sparse, Sparse],
  ): Sparse => {
    if (sameSparse(m, b)) return t;
    if (sameSparse(t, b)) return m;
    const { def, wrappers, fallback } = unwrap(node, from);
    const rule = ruleOf(wrappers);
    const parts = [b, m, t] as const;
    // Deleted against changed is one decision about the whole, not one for each field.
    if (rule === "fields" && !isGone(m) && !isGone(t) && parts.every(isContainer)) {
      const data: JsonObject = {};
      const removed: Path[] = [];
      for (const key of new Set(parts.flatMap(keysOf))) {
        const inner = get(fallback, key);
        const isEntry = def.type === "record";
        const child = isEntry
          ? (def as Extract<NodeDef, { readonly type: "record" }>).valueType
          : fieldOf(def, key);
        // Left behind by a migration. The game does not see it.
        if (!child) continue;
        const [pb, pm, pt] = [part(b, key), part(m, key), part(t, key)];
        // An entry without a default is gone if nothing is stored for it. A field then has the schema's own default.
        const entry = (sparse: Sparse) =>
          isEntry && inner === undefined && sparse.data === undefined ? GONE : sparse;
        const merged = join(child, inner, [...path, key], [entry(pb), entry(pm), entry(pt)]);
        if (merged.data !== undefined) data[key] = merged.data;
        if (merged !== GONE) removed.push(...merged.removed.map((rest) => [key, ...rest]));
      }
      return { data, removed };
    }

    const full = (sparse: Sparse): unknown =>
      isGone(sparse) ? undefined : fill(node, sparse.data, sparse.removed, from);
    const [before, ours, other] = [full(b), full(m), full(t)];
    if (ours !== undefined && other !== undefined) {
      const value = combine(rule, before, ours, other);
      // Given as a whole, so nothing in it follows a default any more.
      if (value !== undefined) {
        const data = toJson(value);
        return { data, removed: leftOut(node, data, from) };
      }
    }
    // Also a counter must not get here: two equal changes of it are two changes.
    if (sameSparse(m, t)) return m;
    if (rule === "latest") return mineIsLater ? m : t;
    asks.push(formatPath(path));
    return prefer === "mine" ? m : t;
  };

  const sparse = join(schema.ast, undefined, [], [base, mine, theirs]);
  return { sparse, asks };
}

function fieldOf(def: NodeDef, key: string): SchemaAST.AST | undefined {
  if (def.type !== "object") return undefined;
  const { shape, catchall } = def as Extract<NodeDef, { readonly type: "object" }>;
  return (get(shape, key) as SchemaAST.AST | undefined) ?? catchall;
}
const GONE: Sparse = { data: undefined, removed: [[]] };
const isGone = ({ removed }: Sparse): boolean => removed.some((path) => path.length === 0);

const isContainer = ({ data }: Sparse): boolean => data === undefined || isObject(data);

const keysOf = ({ data, removed }: Sparse): string[] => [
  ...(isObject(data) ? Object.keys(data) : []),
  ...removed.flatMap(([key]) => (key === undefined ? [] : [String(key)])),
];

const part = ({ data, removed }: Sparse, key: string): Sparse => ({
  data: get(data, key),
  removed: removed
    .filter(([first]) => first !== undefined && String(first) === key)
    .map(([, ...rest]) => rest),
});

/** Undefined if the rule does not say what to do with these values. */
function combine(rule: Rule, base: unknown, mine: unknown, theirs: unknown): unknown {
  if (typeof rule === "function") return rule(mine, theirs, base);
  if (typeof mine === "number" && typeof theirs === "number") {
    if (rule === "max") return Math.max(mine, theirs);
    if (rule === "min") return Math.min(mine, theirs);
    if (rule === "sum") return mine + theirs - (typeof base === "number" ? base : 0);
  }
  if (rule === "union" && Array.isArray(mine) && Array.isArray(theirs)) {
    const has = (list: unknown, item: unknown) =>
      Array.isArray(list) && list.some((other) => same(other, item));
    return [
      ...mine.filter((item) => has(theirs, item) || !has(base, item)),
      ...theirs.filter((item) => !has(mine, item) && !has(base, item)),
    ];
  }
  return undefined;
}
