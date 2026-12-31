import type { SchemaAST } from "effect";

import type { Schema } from "./parse";

/**
 * What the game says about a schema besides its type. It is kept in the schema's AST annotations, which Effect Schema
 * preserves across `.check(...)`, `.annotate(...)`, and decoding defaults.
 */
interface Marks {
  readonly rule: unknown;
  readonly pinned: true;
  readonly repair: unknown;
  readonly atomic: true;
}

const MARKS_KEY = "~@takten/save/marks";

export function marksOnAst(ast: SchemaAST.AST): Partial<Marks> | undefined {
  let merged: Partial<Marks> | undefined = ast.annotations?.[MARKS_KEY] as
    Partial<Marks> | undefined;
  if (ast.checks) {
    for (const check of ast.checks) {
      const next = check.annotations?.[MARKS_KEY] as Partial<Marks> | undefined;
      if (next) merged = { ...merged, ...next };
    }
  }
  const fromContext = ast.context?.annotations?.[MARKS_KEY] as Partial<Marks> | undefined;
  if (fromContext) merged = { ...merged, ...fromContext };
  return merged;
}

/** A copy of the schema, so that other places using it keep their own marks. */
export function mark<S extends Schema>(schema: S, marks: Partial<Marks>): S {
  const all = { ...marksOnAst(schema.ast), ...marks };
  return schema.annotate({ [MARKS_KEY]: all }) as S;
}

/** The outermost mark of a kind. */
export function markOf<K extends keyof Marks>(
  wrappers: readonly SchemaAST.AST[],
  name: K,
): Marks[K] | undefined {
  for (const wrapper of wrappers) {
    const value = marksOnAst(wrapper)?.[name];
    if (value !== undefined) return value;
  }
  return undefined;
}
