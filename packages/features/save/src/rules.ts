import type { SchemaAST } from "effect";

import { children, unwrap } from "./defaults";
import { formatPath, type Path } from "./json";
import { mark, markOf } from "./marks";
import type { Output, Schema } from "./parse";

/** Decides when both devices changed a value since they last agreed. `base` is what they agreed on, if anything. */
export type MergeFunction<T> = (mine: T, theirs: T, base: T | undefined) => T;

type Dynamic<T> = T extends readonly unknown[]
  ? number extends T["length"]
    ? true
    : false
  : false;

/**
 * `latest`: from the save written last. `ask`: the player decides. `max`, `min`. `sum`: both changes of a counter
 * count; it is `pinned`, so that what it started from stays known. `union`: a list as a set, with what either added and
 * without what either removed. `fields`: an object or record is merged field by field, each by its own rule.
 */
export type MergeRule<T> =
  | "latest"
  | "ask"
  | MergeFunction<T>
  | ([NonNullable<T>] extends [number]
      ? "max" | "min" | "sum"
      : [NonNullable<T>] extends [readonly unknown[]]
        ? Dynamic<NonNullable<T>> extends true
          ? "union"
          : never
        : [NonNullable<T>] extends [object]
          ? "fields"
          : never);

export type Rule =
  "latest" | "ask" | "max" | "min" | "sum" | "union" | "fields" | MergeFunction<unknown>;

/**
 * How `openCloud` merges a value that two devices changed. Returns a copy of the schema with the rule. Without a rule a
 * value belongs together and the player is asked. What only one device changed is taken over without asking.
 */
export function mergeWith<S extends Schema>(schema: S, rule: MergeRule<NoInfer<Output<S>>>): S {
  return mark(schema, { rule });
}

export const ruleOf = (wrappers: readonly SchemaAST.AST[]): Rule =>
  (markOf(wrappers, "rule") as Rule | undefined) ?? "ask";

/** What JSON does not keep, and what would be applied again each time a save is edited. */
const REFUSED: Readonly<Record<string, string>> = {
  bigint: "save a string",
  date: "save a number or string",
  declaration: "a save is data only",
  map: "use a record",
  set: "use an array",
  symbol: "save a string",
  transform: "convert the value in the game instead of the schema",
  undefined: "a save is data only",
};
const NEEDS: Readonly<Record<string, readonly string[]>> = {
  fields: ["object", "record"],
  union: ["array"],
  max: ["number"],
  min: ["number"],
  sum: ["number"],
};

/** Throws if a schema has something that cannot be saved or a merge rule that could never be used. */
export function checkSchema(root: Schema, name: string): void {
  const known = [new Set<SchemaAST.AST>(), new Set<SchemaAST.AST>()] as const;
  const visit = (ast: SchemaAST.AST, path: Path, reached: boolean): void => {
    const seen = known[reached ? 1 : 0];
    if (seen.has(ast)) return;
    seen.add(ast);
    const { def, wrappers } = unwrap(ast);
    const place = `[save] "${name}" ${formatPath(path)}`.trimEnd();
    const advice = REFUSED[def.type];
    if (advice) throw new Error(`${place}: ${def.type} cannot be saved: ${advice}`);
    const rule = ruleOf(wrappers);
    if (!reached && rule !== "ask") {
      throw new Error(
        `${place}: mergeWith has no effect unless every object around it has "fields"`,
      );
    }
    const needs = typeof rule === "string" ? NEEDS[rule] : undefined;
    if (needs && !needs.includes(def.type)) {
      throw new Error(`${place}: "${rule}" needs ${needs.join(" or ")}, not ${def.type}`);
    }
    for (const [key, node] of children(def)) visit(node, [...path, key], rule === "fields");
  };
  visit(root.ast, [], true);
}
